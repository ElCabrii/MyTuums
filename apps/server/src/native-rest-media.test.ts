import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import sharp from "sharp";
import { createPgWorker } from "./worker-harness.js";

/**
 * The upload lifecycle through the REST routes in workerd: multipart writes to
 * /api/v1, then reads through the Worker's /media route and R2 binding. The
 * Postgres port of the former D1 rpc media test; the RPC client is gone.
 */
let worker: Awaited<ReturnType<typeof createPgWorker>>;

beforeAll(async () => {
  worker = await createPgWorker();
}, 120_000);

afterAll(async () => {
  await worker?.dispose();
});

const origin = "https://mytuums.com";

/** A multipart write as a browser sends it: a Request sets the boundary, dispatch gets its bytes. */
async function multipart(method: string, path: string, cookie: string, body: FormData) {
  const request = new Request(`${origin}${path}`, { method, headers: { cookie, origin }, body });
  return worker.fetch(path, {
    method,
    headers: Object.fromEntries(request.headers),
    body: new Uint8Array(await request.arrayBuffer()),
  });
}

/** A write that carries no body, with the session cookie and our origin. */
function write(method: string, path: string, cookie: string) {
  return worker.fetch(path, { method, headers: { cookie, origin } });
}

/** A read of a /media path, with the caller's cookie (or none). */
function read(url: string, cookie = "") {
  return worker.fetch(url, { headers: cookie ? { cookie } : {} });
}

it("runs real multipart REST uploads, Postgres visibility, R2 delivery and cleanup in workerd", async () => {
  const owner = await worker.mintSessionCookie({
    email: "pg-owner@example.test",
    username: "pgowner",
  });
  const viewer = await worker.mintSessionCookie({
    email: "pg-viewer@example.test",
    username: "pgviewer",
  });
  const bytes = new Uint8Array(
    await sharp({ create: { width: 192, height: 96, channels: 3, background: "#234567" } })
      .png()
      .toBuffer(),
  );
  const file = () => new File([bytes], "image.png", { type: "image/png" });
  const profileForm = (display: File = file()) => {
    const form = new FormData();
    form.set("original", file());
    form.set("display", display);
    return form;
  };

  const imageResponse = await multipart("PUT", "/api/v1/me/images/avatar", owner, profileForm());
  expect(imageResponse.status, await imageResponse.clone().text()).toBe(200);
  const image = z
    .object({ kind: z.literal("avatar"), url: z.string(), originalUrl: z.string() })
    .parse(await imageResponse.json());
  expect(image.url).toMatch(/^\/media\/avatars\//);

  // The original is the owner's alone; the display image is for any viewer.
  expect((await read(image.originalUrl)).status).toBe(404);
  expect((await read(image.originalUrl, viewer)).status).toBe(404);
  expect((await read(image.originalUrl, owner)).status).toBe(200);
  const display = await read(image.url, viewer);
  expect(display.status).toBe(200);
  expect(display.headers.get("cache-control")).toBe("private, no-store");
  expect(display.headers.get("location")).toBeNull();
  expect(new Uint8Array(await display.arrayBuffer())).toEqual(bytes);
  const thumbnail = await read(`${image.url}.w96.webp`, viewer);
  expect(thumbnail.status).toBe(200);
  expect(await sharp(Buffer.from(await thumbnail.arrayBuffer())).metadata()).toMatchObject({
    width: 96,
    height: 48,
    format: "webp",
  });

  const mediaKeys = async (prefix: string) =>
    Object.keys(await worker.listMedia()).filter((key) => key.startsWith(prefix));

  const postForm = new FormData();
  postForm.set("content", "Private native image");
  postForm.set("isPrivate", "true");
  postForm.append("attachments", file());
  const created = await multipart("POST", "/api/v1/posts", owner, postForm);
  expect(created.status, await created.clone().text()).toBe(200);
  const post = z
    .object({ id: z.string(), attachments: z.array(z.object({ url: z.string() })) })
    .parse(await created.json());
  const postImage = post.attachments[0].url;
  expect((await read(postImage, viewer)).status).toBe(404);
  expect((await read(postImage, owner)).status).toBe(200);
  expect(await mediaKeys("posts/")).toHaveLength(1);

  expect((await write("DELETE", `/api/v1/posts/${post.id}`, owner)).status).toBe(200);
  expect((await read(postImage, owner)).status).toBe(404);
  expect(await mediaKeys("posts/")).toHaveLength(0);

  const removal = await write("DELETE", "/api/v1/me/images/avatar", owner);
  expect(removal.status).toBe(200);
  expect((await read(image.url, viewer)).status).toBe(404);
  expect(await mediaKeys("avatars/")).toHaveLength(0);

  // A display that is not an image is refused before anything is written.
  const invalid = await multipart(
    "PUT",
    "/api/v1/me/images/avatar",
    viewer,
    profileForm(new File(["not an image"], "fake.png", { type: "image/png" })),
  );
  expect(invalid.status).toBe(400);
  expect(
    z.object({ error: z.object({ code: z.string() }) }).parse(await invalid.json()).error.code,
  ).toBe("BAD_REQUEST");
  // The harness writes one identity marker object; every other object must be gone.
  expect(Object.keys(await worker.listMedia()).filter((key) => key !== "environment.json")).toEqual(
    [],
  );
}, 120_000);
