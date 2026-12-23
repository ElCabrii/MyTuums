import { api } from "./testing/api.js";
import { post, user, video, videoCleanup, videoSubmission } from "@my-tuums/db/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { VIDEO_MAX_BYTES } from "./constants.js";
import { StreamError, type StreamService } from "./stream.js";
import { createVideoUploads } from "./video-uploads.js";
import { cleanStreamUploads, expireStreamUploads } from "./stream-cleanup.js";
import { contextFor, createTestUser, failWrites, truncateAll } from "./testing/harness.js";
import { closeDb, db } from "./testing/runtime.js";

beforeEach(async () => {
  await truncateAll();
  await db.delete(video);
});
afterAll(closeDb);

function provider() {
  const objects = new Map<string, { owner: string; uploaded: boolean }>();
  const stream: StreamService = {
    creatorId: (id) => `mytuums-test:${id}`,
    createUpload(id) {
      const uid = crypto.randomUUID().replaceAll("-", "");
      objects.set(uid, { owner: id, uploaded: false });
      return Promise.resolve({ uid, uploadUrl: `https://upload.videodelivery.net/tus/${uid}` });
    },
    status(id, uid) {
      const object = objects.get(uid);
      if (object && object.owner !== id) return Promise.reject(new Error("Wrong owner"));
      return Promise.resolve(
        object
          ? {
              uploaded: object.uploaded,
              ready: false,
              failed: false,
              duration: -1,
              width: 0,
              height: 0,
            }
          : null,
      );
    },
    uploadCaptions: () => Promise.resolve(),
    signedVideoUrl: () => Promise.reject(new Error("Unexpected playback operation")),
    readCaptions: () => Promise.reject(new Error("Unexpected caption operation")),
    remove(id, uid) {
      if (objects.get(uid)?.owner !== id && objects.has(uid))
        return Promise.reject(new Error("Wrong owner"));
      objects.delete(uid);
      return Promise.resolve();
    },
    findUploads: (id) =>
      Promise.resolve([...objects].filter(([, object]) => object.owner === id).map(([uid]) => uid)),
  };
  const uploads = createVideoUploads(db, stream, { dispatch: () => Promise.resolve(false) });
  return { objects, stream, uploads };
}

it("keeps the resumable capability owner-only and requires explicit submission after upload", async () => {
  const owner = await createTestUser();
  const other = await createTestUser();
  const { objects, uploads } = provider();
  const upload = await uploads.begin(owner.id, VIDEO_MAX_BYTES);
  const status = await uploads.status(upload.id, owner.id);
  expect(status.uploadUrl).toMatch(/^https:\/\/upload.videodelivery.net\/tus\//);
  expect(status.expiresAt.getTime() - Date.now()).toBeGreaterThan(86_390_000);
  await expect(uploads.status(upload.id, other.id)).rejects.toMatchObject({ reason: "not_found" });
  await expect(uploads.finish(upload.id, other.id)).rejects.toMatchObject({ reason: "not_found" });
  await expect(uploads.cancel(upload.id, other.id)).rejects.toMatchObject({ reason: "not_found" });
  await expect(uploads.finish(upload.id, owner.id)).rejects.toMatchObject({ reason: "not_ready" });
  for (const value of objects.values()) value.uploaded = true;
  expect(await uploads.finish(upload.id, owner.id)).toEqual({ id: upload.id, state: "uploaded" });
  expect((await uploads.status(upload.id, owner.id)).uploadUrl).toBeNull();
  expect(await db.select().from(post)).toHaveLength(0);
  expect(await db.select().from(videoSubmission)).toHaveLength(0);
  const submission = await uploads.submit({
    videoId: upload.id,
    authorId: owner.id,
    content: "Confirmed",
    parentId: null,
    quotedPostId: null,
    isPrivate: false,
    caption: null,
    captionLanguage: null,
  });
  expect(submission.status).toBe("pending");
  expect(await db.select().from(videoSubmission)).toHaveLength(1);
});

it("rolls back cancellation if cleanup cannot be recorded and retries failed provider deletion", async () => {
  const owner = await createTestUser();
  const { stream, uploads, objects } = provider();
  const upload = await uploads.begin(owner.id, 10);
  const undoCleanup = await failWrites("insert on video_cleanup");
  try {
    await expect(uploads.cancel(upload.id, owner.id)).rejects.toThrow();
  } finally {
    await undoCleanup();
  }
  expect((await uploads.status(upload.id, owner.id)).state).toBe("uploading");
  await uploads.cancel(upload.id, owner.id);
  await uploads.cancel(upload.id, owner.id);
  expect(await db.select().from(videoCleanup)).toHaveLength(1);
  expect((await db.select().from(video))[0].uploadUrl).toBeNull();
  const failed = await cleanStreamUploads(db, {
    ...stream,
    remove: () => Promise.reject(new Error("Unavailable")),
  });
  expect(failed.deferred).toBe(1);
  expect(objects.size).toBe(1);
  await db.update(videoCleanup).set({ nextAttemptAt: new Date(0) });
  await cleanStreamUploads(db, stream);
  expect(objects.size).toBe(0);
  // A quiet tombstone still protects against late visibility of an ambiguous create.
  expect(await db.select().from(videoCleanup)).toHaveLength(1);
});

it("retains a late provider UID when account deletion wins during upload creation", async () => {
  const owner = await createTestUser();
  const fake = provider();
  const create = fake.stream.createUpload.bind(fake.stream);
  const uploads = createVideoUploads(
    db,
    {
      ...fake.stream,
      async createUpload(...args) {
        await db.delete(user).where(eq(user.id, owner.id));
        return create(...args);
      },
    },
    { dispatch: () => Promise.resolve(false) },
  );
  await expect(uploads.begin(owner.id, 10)).rejects.toMatchObject({ reason: "unavailable" });
  const [debt] = await db.select().from(videoCleanup);
  expect(debt.streamUid).toBe([...fake.objects.keys()][0]);
  await cleanStreamUploads(db, fake.stream);
  expect(fake.objects.size).toBe(0);
  await db.update(videoCleanup).set({ createdAt: new Date(0), nextAttemptAt: new Date(0) });
  await cleanStreamUploads(db, fake.stream);
  expect(await db.select().from(videoCleanup)).toHaveLength(0);
  expect(await db.select().from(video)).toHaveLength(0);
});

it("reaps a provider creation that appears after its first empty recovery scan", async () => {
  const owner = await createTestUser();
  const fake = provider();
  let delayedOwner = "";
  const uploads = createVideoUploads(
    db,
    {
      ...fake.stream,
      createUpload(id) {
        delayedOwner = id;
        return Promise.reject(new Error("Creation acknowledgement lost"));
      },
    },
    { dispatch: () => Promise.resolve(false) },
  );
  await expect(uploads.begin(owner.id, 10)).rejects.toThrow();
  await cleanStreamUploads(db, fake.stream);
  expect(await db.select().from(videoCleanup)).toHaveLength(1);
  fake.objects.set("a".repeat(32), { owner: delayedOwner, uploaded: true });
  await db.update(videoCleanup).set({ nextAttemptAt: new Date(0) });
  await cleanStreamUploads(db, fake.stream);
  expect(fake.objects.size).toBe(0);
});

it("expires abandoned uploads and cannot resurrect cancellation during completion", async () => {
  const owner = await createTestUser();
  const fake = provider();
  const expired = await fake.uploads.begin(owner.id, 10);
  await db
    .update(video)
    .set({ expiresAt: new Date(0) })
    .where(eq(video.id, expired.id));
  expect(await expireStreamUploads(db)).toBe(1);
  await expect(fake.uploads.status(expired.id, owner.id)).rejects.toMatchObject({
    reason: "unavailable",
  });
  const upload = await fake.uploads.begin(owner.id, 10);
  const uploads = createVideoUploads(
    db,
    {
      ...fake.stream,
      async status() {
        await fake.uploads.cancel(upload.id, owner.id);
        return { uploaded: true, ready: false, failed: false, duration: -1, width: 0, height: 0 };
      },
    },
    { dispatch: () => Promise.resolve(false) },
  );
  await expect(uploads.finish(upload.id, owner.id)).rejects.toMatchObject({
    reason: "unavailable",
  });
  expect((await db.select().from(video).where(eq(video.id, upload.id)))[0].state).toBe("cancelled");
});

it("recovers provider completion after an interrupted status request and repeated finish", async () => {
  const owner = await createTestUser();
  const fake = provider();
  const upload = await fake.uploads.begin(owner.id, 100);
  for (const object of fake.objects.values()) object.uploaded = true;
  let unavailable = true;
  const uploads = createVideoUploads(
    db,
    {
      ...fake.stream,
      status(...args) {
        if (unavailable) return Promise.reject(new Error("Provider response lost"));
        return fake.stream.status(...args);
      },
    },
    { dispatch: () => Promise.resolve(false) },
  );
  await expect(uploads.finish(upload.id, owner.id)).rejects.toThrow();
  expect((await uploads.status(upload.id, owner.id)).state).toBe("uploading");
  unavailable = false;
  expect(await uploads.finish(upload.id, owner.id)).toEqual({ id: upload.id, state: "uploaded" });
  expect(await uploads.finish(upload.id, owner.id)).toEqual({ id: upload.id, state: "uploaded" });
});

it("allows three uploads in progress per account and frees a place when one is cancelled or expires", async () => {
  const owner = await createTestUser();
  const other = await createTestUser();
  const { objects, uploads } = provider();
  const first = await uploads.begin(owner.id, 10);
  await uploads.begin(owner.id, 10);
  const third = await uploads.begin(owner.id, 10);
  // Nothing finished can be discarded, so a fourth in-progress upload is refused.
  await expect(uploads.begin(owner.id, 10)).rejects.toMatchObject({ reason: "limit" });
  // The refusal happens before the provider is asked for anything.
  expect(objects.size).toBe(3);
  expect(await db.select().from(video).where(eq(video.authorId, owner.id))).toHaveLength(3);
  await uploads.begin(other.id, 10);

  await uploads.cancel(first.id, owner.id);
  await uploads.begin(owner.id, 10);
  await expect(uploads.begin(owner.id, 10)).rejects.toMatchObject({ reason: "limit" });

  // An expired upload no longer counts, even before the sweep marks it cancelled.
  await db
    .update(video)
    .set({ expiresAt: new Date(0) })
    .where(eq(video.id, third.id));
  await uploads.begin(owner.id, 10);
});

const unposted = async (authorId: string) =>
  (await db.select().from(video).where(eq(video.authorId, authorId))).filter((row) =>
    ["uploading", "uploaded"].includes(row.state),
  );

async function finishedUploads(count: number) {
  const owner = await createTestUser();
  const fake = provider();
  const ids: string[] = [];
  for (let index = 0; index < count; index++) ids.push((await fake.uploads.begin(owner.id, 10)).id);
  for (const object of fake.objects.values()) object.uploaded = true;
  for (const id of ids) await fake.uploads.finish(id, owner.id);
  return { owner, ids, ...fake };
}

it("discards the oldest finished-but-unposted upload when a fourth one starts", async () => {
  const { owner, ids, uploads } = await finishedUploads(3);
  const fourth = await uploads.begin(owner.id, 10);
  const states = new Map(
    (await db.select().from(video).where(eq(video.authorId, owner.id))).map((row) => [
      row.id,
      row.state,
    ]),
  );
  expect(states.get(ids[0])).toBe("cancelled");
  expect(states.get(ids[1])).toBe("uploaded");
  expect(states.get(ids[2])).toBe("uploaded");
  expect(states.get(fourth.id)).toBe("uploading");
  // The same cleanup record a plain cancel leaves, so Stream's copy is deleted later.
  expect((await db.select().from(videoCleanup)).map((row) => row.videoId)).toEqual([ids[0]]);
  // The page that held the evicted draft meets the usual refusal.
  await expect(uploads.finish(ids[0], owner.id)).rejects.toMatchObject({ reason: "unavailable" });
});

it("discards a finished upload, never one still in progress, and not a submitted one", async () => {
  const owner = await createTestUser();
  const { objects, uploads } = provider();
  const inProgress = await uploads.begin(owner.id, 10);
  const finished = await uploads.begin(owner.id, 10);
  const submitted = await uploads.begin(owner.id, 10);
  for (const object of objects.values()) object.uploaded = true;
  await uploads.finish(finished.id, owner.id);
  await uploads.finish(submitted.id, owner.id);
  await db.update(video).set({ state: "queued" }).where(eq(video.id, submitted.id));
  // Two count (in progress, finished); the submitted one is the post's now.
  await uploads.begin(owner.id, 10);
  await expect(uploads.begin(owner.id, 10)).resolves.toBeTruthy();
  const rows = new Map(
    (await db.select().from(video).where(eq(video.authorId, owner.id))).map((row) => [
      row.id,
      row.state,
    ]),
  );
  expect(rows.get(finished.id)).toBe("cancelled");
  expect(rows.get(submitted.id)).toBe("queued");
  expect(rows.get(inProgress.id)).toBe("uploading");
});

it("keeps exactly three unposted videos when two uploads start at once at the cap", async () => {
  const { owner, ids, uploads } = await finishedUploads(3);
  const results = await Promise.allSettled([
    uploads.begin(owner.id, 10),
    uploads.begin(owner.id, 10),
  ]);
  expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
  const live = await unposted(owner.id);
  expect(live).toHaveLength(3);
  // Each begin discarded a different video: the two oldest.
  expect(live.map((row) => row.id)).not.toContain(ids[0]);
  expect(live.map((row) => row.id)).not.toContain(ids[1]);
  expect(live.map((row) => row.id)).toContain(ids[2]);
});

it("lets only three of many simultaneous uploads through", async () => {
  const owner = await createTestUser();
  const { objects, uploads } = provider();
  const results = await Promise.allSettled(
    Array.from({ length: 6 }, () => uploads.begin(owner.id, 10)),
  );
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(3);
  for (const result of results.filter((result) => result.status === "rejected"))
    expect(result.reason).toMatchObject({ reason: "limit" });
  expect(await db.select().from(video)).toHaveLength(3);
  expect(objects.size).toBe(3);
});

it("does not let failed provider requests hold a place, and keeps their cleanup", async () => {
  const owner = await createTestUser();
  const fake = provider();
  let failing = true;
  const uploads = createVideoUploads(
    db,
    {
      ...fake.stream,
      createUpload: (...args) =>
        failing
          ? Promise.reject(new Error("Creation acknowledgement lost"))
          : fake.stream.createUpload(...args),
    },
    { dispatch: () => Promise.resolve(false) },
  );
  for (let attempt = 0; attempt < 4; attempt++)
    await expect(uploads.begin(owner.id, 10)).rejects.toThrow("lost");
  // Each failed create left a cancelled row and a cleanup record for a Stream upload that may exist.
  expect(await db.select().from(videoCleanup)).toHaveLength(4);
  failing = false;
  for (let attempt = 0; attempt < 3; attempt++) await uploads.begin(owner.id, 10);
  await expect(uploads.begin(owner.id, 10)).rejects.toMatchObject({ reason: "limit" });
});

it("tells the caller the limit through the video.begin procedure", async () => {
  const owner = await createTestUser();
  const { uploads } = provider();
  for (let count = 0; count < 3; count++) await uploads.begin(owner.id, 10);
  await expect(
    api.video.begin({ ...contextFor(owner), videoUploads: uploads }, { byteSize: 10 }),
  ).rejects.toMatchObject({
    code: "TOO_MANY_REQUESTS",
    message: "You already have 3 unfinished video uploads. Finish or cancel one, then try again.",
    data: { code: "VIDEO_UPLOAD_LIMIT" },
  });
});

it("logs why a provider cleanup was deferred, without the video's private data", async () => {
  const owner = await createTestUser();
  const { stream, uploads } = provider();
  const upload = await uploads.begin(owner.id, 10);
  await uploads.cancel(upload.id, owner.id);
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await cleanStreamUploads(db, {
      ...stream,
      remove: () => Promise.reject(new StreamError("ownership")),
    });
    await db.update(videoCleanup).set({ nextAttemptAt: new Date(0) });
    await cleanStreamUploads(db, {
      ...stream,
      remove: () => Promise.reject(new TypeError("fetch failed")),
    });
    await db.update(videoCleanup).set({ nextAttemptAt: new Date(0) });
    // A refused listing proves nothing was deleted, so the debt must survive it.
    await cleanStreamUploads(db, {
      ...stream,
      findUploads: () =>
        Promise.reject(new StreamError("unavailable", { operation: "find_uploads", status: 403 })),
    });
    const log = {
      event: "stream_cleanup_deferred",
      level: "error",
      service: "jobs",
      hasStreamUid: true,
    };
    expect(spy.mock.calls).toEqual([
      [{ ...log, reason: "ownership", attempts: 1 }],
      [{ ...log, reason: "TypeError", errorClass: "TypeError", attempts: 2 }],
      [{ ...log, reason: "unavailable", operation: "find_uploads", status: 403, attempts: 3 }],
    ]);
    expect(await db.select().from(videoCleanup)).toMatchObject([
      { videoId: upload.id, attempts: 3 },
    ]);
  } finally {
    spy.mockRestore();
  }
});
