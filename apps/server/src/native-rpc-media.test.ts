import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import sharp from "sharp";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import { SimpleCsrfProtectionLinkPlugin } from "@orpc/client/plugins";
import type { RouterClient } from "@orpc/server";
import type { AppRouter } from "@my-tuums/api/cloudflare-app-pg";
import { LEGAL_VERSION } from "@my-tuums/auth/rules";
import { createPgWorker } from "./worker-harness.js";

/**
 * The port of the former D1 rpc/media native test to the Postgres harness: real
 * multipart RPC uploads, Postgres visibility, R2 delivery and cleanup in
 * workerd, against the same Worker artifact the deployment builds.
 */
let worker: Awaited<ReturnType<typeof createPgWorker>>;

beforeAll(async () => {
  worker = await createPgWorker();
}, 120_000);

afterAll(async () => {
  await worker?.dispose();
});

const origin = "https://mytuums.com";

async function signIn(name: string) {
  const credentials = {
    email: `${name}@example.com`,
    password: `Synthetic-${name}-passphrase-123!`,
  };
  const headers = {
    origin,
    "content-type": "application/json",
    "x-mytuums-client-ip": "203.0.113.20",
  };
  const signup = await worker.fetch("/api/auth/sign-up/email", {
    method: "POST",
    headers,
    body: JSON.stringify({
      ...credentials,
      name,
      username: name,
      dateOfBirth: "2000-01-01",
      legalAcceptedAt: new Date().toISOString(),
      legalVersion: LEGAL_VERSION,
    }),
  });
  expect(signup.status, await signup.clone().text()).toBe(200);
  // Verification delivery has its own native test; this fixture needs two real sessions.
  await worker.database.pool.query('update "user" set email_verified = true where email = $1', [
    credentials.email,
  ]);
  const response = await worker.fetch("/api/auth/sign-in/email", {
    method: "POST",
    headers,
    body: JSON.stringify(credentials),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

function client(cookie: string) {
  return createORPCClient<RouterClient<AppRouter>>(
    new RPCLink({
      url: `${origin}/rpc`,
      plugins: [new SimpleCsrfProtectionLinkPlugin()],
      async fetch(request) {
        const headers = new Headers(request.headers);
        headers.set("origin", origin);
        headers.set("cookie", cookie);
        headers.set("x-mytuums-client-ip", "203.0.113.20");
        const url = new URL(request.url);
        const response = await worker.fetch(url.pathname + url.search, {
          method: request.method,
          headers: Object.fromEntries(headers),
          body: request.body ? new Uint8Array(await request.arrayBuffer()) : undefined,
        });
        return new Response(await response.arrayBuffer(), {
          status: response.status,
          headers: Object.fromEntries(response.headers),
        });
      },
    }),
  );
}

it("runs real multipart RPC uploads, Postgres visibility, R2 delivery and cleanup in workerd", async () => {
  // The D1 suite's esbuild-metafile check, ported to Wrangler's sourcemap: no
  // provider SDK or image/HTTP library may ship inside the Worker bundle.
  expect(
    worker.bundleInputs.filter((name) => /node_modules\/(?:@aws-sdk|sharp|undici)\//.test(name)),
  ).toEqual([]);
  expect((await worker.fetchOrigin("https://alternate.workers.dev/login")).status).toBe(404);
  const shell = await worker.fetch("/login");
  expect(shell.status).toBe(200);
  await shell.text();
  expect(shell.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect((await worker.fetch("/assets/missing.js")).status).toBe(404);
  expect((await worker.fetch("/api/auth/admin/ban-user")).status).toBe(404);
  expect((await worker.fetch("/health")).status).toBe(200);

  const ownerCookie = await signIn("nativeowner");
  const viewerCookie = await signIn("nativeviewer");
  const owner = client(ownerCookie);
  const viewer = client(viewerCookie);
  await expect(client("").me()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  const csrfRefusal = await worker.fetch("/rpc/me", {
    method: "POST",
    headers: { cookie: ownerCookie, "content-type": "application/json" },
    body: "{}",
  });
  expect(csrfRefusal.status).toBe(403);
  const bytes = new Uint8Array(
    await sharp({ create: { width: 192, height: 96, channels: 3, background: "#234567" } })
      .png()
      .toBuffer(),
  );
  const file = () => new File([bytes], "image.png", { type: "image/png" });
  const image = await owner.user.uploadImage({
    kind: "avatar",
    original: file(),
    display: file(),
  });
  expect(image.url).toMatch(/^\/media\/avatars\//);
  const read = (url: string, cookie = "") => worker.fetch(url, { headers: { cookie } });
  expect((await read(image.originalUrl)).status).toBe(404);
  expect((await read(image.originalUrl, viewerCookie)).status).toBe(404);
  expect((await read(image.originalUrl, ownerCookie)).status).toBe(200);
  const display = await read(image.url, viewerCookie);
  expect(display.status).toBe(200);
  expect(display.headers.get("cache-control")).toBe("private, no-store");
  expect(display.headers.get("location")).toBeNull();
  expect(new Uint8Array(await display.arrayBuffer())).toEqual(bytes);
  const thumbnail = await read(`${image.url}.w96.webp`, viewerCookie);
  expect(thumbnail.status).toBe(200);
  expect(await sharp(Buffer.from(await thumbnail.arrayBuffer())).metadata()).toMatchObject({
    width: 96,
    height: 48,
    format: "webp",
  });
  const post = await owner.post.create({
    content: "Private native image",
    isPrivate: true,
    attachments: [file()],
  });
  const postImage = z.object({ attachments: z.array(z.object({ url: z.string() })) }).parse(post)
    .attachments[0].url;
  expect((await read(postImage, viewerCookie)).status).toBe(404);
  expect((await read(postImage, ownerCookie)).status).toBe(200);
  const mediaKeys = async (prefix: string) =>
    Object.keys(await worker.listMedia()).filter((key) => key.startsWith(prefix));
  expect(await mediaKeys("posts/")).toHaveLength(1);
  await owner.post.delete({ postId: post.id });
  expect((await read(postImage, ownerCookie)).status).toBe(404);
  expect(await mediaKeys("posts/")).toHaveLength(0);
  await owner.user.removeImage({ kind: "avatar" });
  expect((await read(image.url, viewerCookie)).status).toBe(404);
  expect(await mediaKeys("avatars/")).toHaveLength(0);
  await expect(
    viewer.user.uploadImage({
      kind: "avatar",
      original: new File(["not an image"], "fake.png", { type: "image/png" }),
      display: file(),
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  // The empty-bucket expectation, unchanged: the harness writes exactly one
  // identity marker object, so filter that key out and require everything
  // else to be gone — any other unexpected object still fails.
  expect(Object.keys(await worker.listMedia()).filter((key) => key !== "environment.json")).toEqual(
    [],
  );
}, 120_000);
