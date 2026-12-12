import { call } from "@orpc/server";
import { video } from "@my-tuums/db/schema";
import { beforeEach, expect, it } from "vitest";
import type { z } from "zod";
import { VIDEO_MAX_BYTES, VIDEO_MAX_UNFINISHED_UPLOADS } from "../constants.js";
import type { StreamService } from "../stream.js";
import { contextFor, createTestUser, truncateAll, type TestUser } from "../testing/harness.js";
import { restRequest } from "../testing/rest.js";
import { db } from "../testing/runtime.js";
import { videoRouter } from "../videos.js";
import { createVideoUploads } from "../video-uploads.js";
import { restErrorSchema } from "./contract.js";
import {
  cancelVideoUploadResultSchema,
  finishVideoUploadResultSchema,
  pendingVideosSchema,
  videoRoutes,
  videoStatusSchema,
  videoUploadSchema,
} from "./videos/contract.js";

const videos = "/api/v1/videos";

/** A Stream that has already received every byte, so `finish` can succeed. */
const stream: StreamService = {
  creatorId: (id) => `mytuums-test:${id}`,
  createUpload: (id) => {
    const uid = id.replaceAll("-", "").padEnd(32, "0").slice(0, 32);
    return Promise.resolve({ uid, uploadUrl: `https://upload.videodelivery.net/tus/${uid}` });
  },
  status: () =>
    Promise.resolve({
      uploaded: true,
      ready: false,
      failed: false,
      duration: -1,
      width: 0,
      height: 0,
    }),
  uploadCaptions: () => Promise.resolve(),
  signedVideoUrl: () => Promise.reject(new Error("Unexpected playback operation")),
  readCaptions: () => Promise.reject(new Error("Unexpected caption operation")),
  remove: () => Promise.resolve(),
  findUploads: () => Promise.resolve([]),
};
const videoUploads = createVideoUploads(db, stream, { dispatch: () => Promise.resolve(false) });

function send(path: string, init: RequestInit = {}, account?: TestUser, enabled = true) {
  return restRequest(path, init, account, { videoUploads: enabled ? videoUploads : null });
}

function begin(account: TestUser, body: object = { byteSize: 10, contentType: "video/mp4" }) {
  return send(
    videos,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    account,
  );
}

async function success<Schema extends z.ZodType>(
  pending: Response | Promise<Response>,
  schema: Schema,
): Promise<z.output<Schema>> {
  const response = await pending;
  const body: unknown = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  const parsed = schema.parse(body);
  expect(parsed).toEqual(body);
  return parsed;
}

async function failure(pending: Response | Promise<Response>, status: number, code: string) {
  const response = await pending;
  expect(response.status).toBe(status);
  const { error } = restErrorSchema.parse(await response.json());
  expect(error.code).toBe(code);
  return error;
}

/** What an oRPC result looks like once it has crossed the wire. */
function wire<T>(value: T): T {
  // SAFETY: the oRPC results compared here hold only JSON-safe fields besides Date.
  return JSON.parse(JSON.stringify(value)) as T;
}

beforeEach(async () => {
  await truncateAll();
  await db.delete(video);
});

it("answers every video route 401 to a signed-out visitor", async () => {
  const owner = await createTestUser();
  const upload = await success(begin(owner), videoUploadSchema);
  for (const route of videoRoutes) {
    const path = route.path.replace("{videoId}", upload.id);
    await failure(send(path, { method: route.method.toUpperCase() }), 401, "UNAUTHORIZED");
  }
});

it("serves the same upload lifecycle as oRPC, named fields only", async () => {
  const owner = await createTestUser();
  const context = { ...contextFor(owner), videoUploads };
  const upload = await success(begin(owner), videoUploadSchema);
  expect(upload.byteSize).toBe(10);

  const status = await success(send(`${videos}/${upload.id}`, {}, owner), videoStatusSchema);
  expect(status).toEqual(wire(await call(videoRouter.status, { videoId: upload.id }, { context })));
  expect(status).toMatchObject({ state: "uploading", postId: null });
  expect(status.uploadUrl).toMatch(/^https:\/\/upload\.videodelivery\.net\/tus\//);

  const finished = await success(
    send(`${videos}/${upload.id}/finish`, { method: "POST" }, owner),
    finishVideoUploadResultSchema,
  );
  expect(finished).toEqual({ id: upload.id, state: "uploaded" });
  expect(finished).toEqual(
    wire(await call(videoRouter.finish, { videoId: upload.id }, { context })),
  );
  expect(
    (await success(send(`${videos}/${upload.id}`, {}, owner), videoStatusSchema)).uploadUrl,
  ).toBeNull();

  await videoUploads.submit({
    videoId: upload.id,
    authorId: owner.id,
    content: "hello",
    parentId: null,
    quotedPostId: null,
    isPrivate: false,
    caption: null,
    captionLanguage: null,
  });
  const pending = await success(send("/api/v1/me/pending-videos", {}, owner), pendingVideosSchema);
  expect(pending).toEqual(wire(await call(videoRouter.pending, {}, { context })));
  expect(pending).toHaveLength(1);

  expect(
    await success(
      send(`${videos}/${upload.id}`, { method: "DELETE" }, owner),
      cancelVideoUploadResultSchema,
    ),
  ).toEqual({ videoId: upload.id });
});

it("keeps one account's uploads invisible to another", async () => {
  const owner = await createTestUser();
  const other = await createTestUser();
  const upload = await success(begin(owner), videoUploadSchema);
  await failure(send(`${videos}/${upload.id}`, {}, other), 404, "NOT_FOUND");
  await failure(send(`${videos}/${upload.id}/finish`, { method: "POST" }, other), 404, "NOT_FOUND");
  await failure(send(`${videos}/${upload.id}`, { method: "DELETE" }, other), 404, "NOT_FOUND");
  expect(await success(send("/api/v1/me/pending-videos", {}, other), pendingVideosSchema)).toEqual(
    [],
  );
  expect((await success(send(`${videos}/${upload.id}`, {}, owner), videoStatusSchema)).state).toBe(
    "uploading",
  );
});

it("refuses the fourth unfinished upload with the VIDEO_UPLOAD_LIMIT code", async () => {
  const owner = await createTestUser();
  for (let i = 0; i < VIDEO_MAX_UNFINISHED_UPLOADS; i++)
    await success(begin(owner), videoUploadSchema);
  const error = await failure(begin(owner), 429, "TOO_MANY_REQUESTS");
  expect(error.details).toEqual({ code: "VIDEO_UPLOAD_LIMIT" });
});

it("refuses bad input and unavailable uploads in the REST error format", async () => {
  const owner = await createTestUser();
  await failure(
    begin(owner, { byteSize: VIDEO_MAX_BYTES + 1, contentType: "video/mp4" }),
    400,
    "BAD_REQUEST",
  );
  await failure(begin(owner, { byteSize: 10, contentType: "video/avi" }), 400, "BAD_REQUEST");
  await failure(send(`${videos}/not-a-uuid`, {}, owner), 400, "BAD_REQUEST");
  await failure(
    send(
      videos,
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
      owner,
      false,
    ),
    400,
    "BAD_REQUEST",
  );
  await failure(
    send(
      videos,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ byteSize: 10, contentType: "video/mp4" }),
      },
      owner,
      false,
    ),
    503,
    "SERVICE_UNAVAILABLE",
  );
});
