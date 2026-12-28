import { video, videoSubmission } from "@my-tuums/db/schema";
import { eq } from "drizzle-orm";
import { beforeEach, expect, it } from "vitest";
import type { z } from "zod";
import { VIDEO_MAX_BYTES, VIDEO_MAX_UNFINISHED_UPLOADS } from "../constants.js";
import type { ApiServices } from "../context.js";
import type { StreamService } from "../stream.js";
import {
  createTestUser,
  nextMillisecond,
  seedPosts,
  truncateAll,
  type TestUser,
} from "../testing/harness.js";
import { restRequest } from "../testing/rest.js";
import { db } from "../testing/runtime.js";
import { createVideoUploads } from "../video-uploads.js";
import { restErrorSchema } from "./contract.js";
import {
  type beginVideoUploadBodySchema,
  cancelVideoUploadResultSchema,
  finishVideoUploadResultSchema,
  pendingVideosSchema,
  videoRoutes,
  videoStatusSchema,
  videoUploadSchema,
} from "./videos/contract.js";

const videos = "/api/v1/videos";
const defaultBody: BeginBody = { byteSize: 10, contentType: "video/mp4" };

/** Whether Stream has received every byte; `finish` succeeds only once it has. */
let uploaded = true;
const stream: StreamService = {
  creatorId: (id) => `mytuums-test:${id}`,
  createUpload: (id) => {
    const uid = id.replaceAll("-", "").padEnd(32, "0").slice(0, 32);
    return Promise.resolve({ uid, uploadUrl: `https://upload.videodelivery.net/tus/${uid}` });
  },
  status: () =>
    Promise.resolve({
      uploaded,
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

function send(
  path: string,
  init: RequestInit = {},
  account?: TestUser,
  services: Partial<ApiServices> = {},
) {
  return restRequest(path, init, account, { videoUploads, ...services });
}

type BeginBody = z.input<typeof beginVideoUploadBodySchema>;
/** The bad-input cases send what the schema refuses, so the body is widened to the wire. */
type WireBeginBody = { byteSize: number | string; contentType: string };

function begin(account: TestUser, body: WireBeginBody = defaultBody) {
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

beforeEach(async () => {
  uploaded = true;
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

it("serves the upload lifecycle, named fields only", async () => {
  const owner = await createTestUser();
  const upload = await success(begin(owner), videoUploadSchema);
  const [stored] = await db.select().from(video).where(eq(video.id, upload.id));
  const begun = { id: upload.id, byteSize: 10, expiresAt: stored.expiresAt.toISOString() };
  expect(upload).toEqual(begun);

  const status = await success(send(`${videos}/${upload.id}`, {}, owner), videoStatusSchema);
  expect(status).toEqual({
    ...begun,
    state: "uploading",
    postId: null,
    uploadUrl: `https://upload.videodelivery.net/tus/${upload.id.replaceAll("-", "")}`,
  });

  // Finishing twice answers the same.
  for (let repeat = 0; repeat < 2; repeat += 1) {
    expect(
      await success(
        send(`${videos}/${upload.id}/finish`, { method: "POST" }, owner),
        finishVideoUploadResultSchema,
      ),
    ).toEqual({ id: upload.id, state: "uploaded" });
  }
  expect(
    (await success(send(`${videos}/${upload.id}`, {}, owner), videoStatusSchema)).uploadUrl,
  ).toBeNull();

  // A reply, then a private quote: between them no field is null in both.
  const [{ id: targetId }] = await seedPosts(owner.id, 1);
  const quoting = await success(begin(owner), videoUploadSchema);
  await success(
    send(`${videos}/${quoting.id}/finish`, { method: "POST" }, owner),
    finishVideoUploadResultSchema,
  );
  const reply = {
    videoId: upload.id,
    content: "hello",
    parentId: targetId,
    quotedPostId: null,
    isPrivate: false,
  };
  const quote = {
    videoId: quoting.id,
    content: "look",
    parentId: null,
    quotedPostId: targetId,
    isPrivate: true,
  };
  for (const submission of [reply, quote]) {
    await videoUploads.submit({
      ...submission,
      authorId: owner.id,
      caption: null,
      captionLanguage: null,
    });
    await nextMillisecond();
  }
  const saved = async (videoId: string) => {
    const [row] = await db
      .select()
      .from(videoSubmission)
      .where(eq(videoSubmission.videoId, videoId));
    return { id: row.postId, createdAt: row.createdAt.toISOString() };
  };
  expect(await success(send("/api/v1/me/pending-videos", {}, owner), pendingVideosSchema)).toEqual({
    items: [
      { ...quote, ...(await saved(quoting.id)) },
      { ...reply, ...(await saved(upload.id)) },
    ],
    nextCursor: null,
  });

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
  expect(await success(send("/api/v1/me/pending-videos", {}, other), pendingVideosSchema)).toEqual({
    items: [],
    nextCursor: null,
  });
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
      { videoUploads: null },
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
      { videoUploads: null },
    ),
    503,
    "SERVICE_UNAVAILABLE",
  );
});

it("refuses to finish an upload Stream has not fully received", async () => {
  const owner = await createTestUser();
  const upload = await success(begin(owner), videoUploadSchema);
  uploaded = false;
  const error = await failure(
    send(`${videos}/${upload.id}/finish`, { method: "POST" }, owner),
    400,
    "BAD_REQUEST",
  );
  expect(error.message).toBe("The video upload is not complete.");
  expect((await success(send(`${videos}/${upload.id}`, {}, owner), videoStatusSchema)).state).toBe(
    "uploading",
  );
});

it("pauses the three writes in maintenance and refuses them cross-site", async () => {
  const owner = await createTestUser();
  const upload = await success(begin(owner), videoUploadSchema);
  const writes = [
    { path: videos, method: "POST", body: JSON.stringify(defaultBody) },
    { path: `${videos}/${upload.id}/finish`, method: "POST" },
    { path: `${videos}/${upload.id}`, method: "DELETE" },
  ];
  for (const { path, ...init } of writes) {
    const headers = { "content-type": "application/json" };
    await failure(
      send(path, { ...init, headers }, owner, { writesBlocked: true }),
      503,
      "SERVICE_UNAVAILABLE",
    );
    for (const forged of [{ origin: "https://evil.example" }, { "sec-fetch-site": "cross-site" }])
      await failure(
        send(path, { ...init, headers: { ...headers, ...forged } }, owner),
        403,
        "FORBIDDEN",
      );
  }
  // Reads stay open in maintenance.
  await success(
    send(`${videos}/${upload.id}`, {}, owner, { writesBlocked: true }),
    videoStatusSchema,
  );
});
