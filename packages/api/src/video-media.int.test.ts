import {
  conversation,
  conversationParticipant,
  message,
  messageAttachment,
  post,
  postAttachment,
  user,
  userBlock,
  video,
} from "@my-tuums/db/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createTestUser, seedPosts, truncateAll, videoPlaybackColumns } from "./testing/harness.js";
import { closeDb, db } from "./testing/runtime.js";
import { resolveVideoMedia, type VideoMediaTiming } from "./video-media.js";
import { publicPostHead } from "./public-post-head.js";
import type { StreamService } from "./stream.js";

beforeEach(async () => {
  await truncateAll();
  await db.delete(video);
});
afterAll(closeDb);

async function published() {
  const author = await createTestUser();
  const [target] = await seedPosts(author.id, 1);
  const id = crypto.randomUUID();
  await db.insert(video).values({
    id,
    authorId: author.id,
    postId: target.id,
    state: "published",
    streamCreatorId: `mytuums-test:${id}`,
    streamUid: id.replaceAll("-", ""),
    byteSize: 100,
    expiresAt: new Date(),
    ...videoPlaybackColumns({ width: 640, height: 360, duration: 4.5, captionLanguage: "en" }),
  });
  await db.insert(postAttachment).values({
    postId: target.id,
    videoId: id,
    position: 0,
    mediaPath: `/media/videos/${id}/master.m3u8`,
    contentType: "application/vnd.apple.mpegurl",
    byteSize: 100,
    width: 640,
    height: 360,
  });
  return { author, postId: target.id, id, prefix: `videos/${id}/` };
}

const delivery: Pick<StreamService, "signedVideoUrl" | "readCaptions"> = {
  signedVideoUrl: (_uid, kind, time) =>
    Promise.resolve(
      `https://customer-synthetic.cloudflarestream.com/signed-token/${kind}?time=${time}`,
    ),
  readCaptions: () => Promise.resolve("WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nhello\n"),
};

it("gates manifest tokens, posters, previews and captions on current post visibility", async () => {
  const item = await published();
  const stranger = await createTestUser();
  await db.update(post).set({ isPrivate: true }).where(eq(post.id, item.postId));
  const resources = ["master.m3u8", "cover.jpg", "previews.vtt", "preview-2.jpg", "captions.vtt"];
  const noAccess: typeof delivery = {
    signedVideoUrl: () => Promise.reject(new Error("Unauthorized provider call")),
    readCaptions: () => Promise.reject(new Error("Unauthorized provider call")),
  };
  for (const resource of resources) {
    expect(await resolveVideoMedia(db, noAccess, item.prefix + resource, null)).toBeNull();
    expect(await resolveVideoMedia(db, noAccess, item.prefix + resource, stranger.id)).toBeNull();
    expect(
      await resolveVideoMedia(db, delivery, item.prefix + resource, item.author.id),
    ).not.toBeNull();
  }
  for (const resource of ["source", "360.m3u8", "arbitrary.jpg", "preview-1.jpg", "preview-6.jpg"])
    expect(
      await resolveVideoMedia(db, noAccess, item.prefix + resource, item.author.id),
    ).toBeNull();
  await db.update(post).set({ isPrivate: false }).where(eq(post.id, item.postId));
  expect(await resolveVideoMedia(db, delivery, item.prefix + "master.m3u8", null)).not.toBeNull();
  expect(await publicPostHead(db, item.postId)).toMatchObject({
    imagePath: `/media/${item.prefix}cover.jpg`,
  });
  await db.update(post).set({ removedAt: new Date() }).where(eq(post.id, item.postId));
  expect(
    await resolveVideoMedia(db, noAccess, item.prefix + "master.m3u8", stranger.id),
  ).toBeNull();
  expect(
    await resolveVideoMedia(db, delivery, item.prefix + "master.m3u8", item.author.id),
  ).not.toBeNull();
  await db.update(user).set({ role: "moderator" }).where(eq(user.id, stranger.id));
  expect(
    await resolveVideoMedia(db, delivery, item.prefix + "master.m3u8", stranger.id),
  ).not.toBeNull();
});

it("rechecks visibility after a provider round-trip and never serves an unpublished video", async () => {
  const item = await published();
  const stranger = await createTestUser();
  const late: typeof delivery = {
    ...delivery,
    async signedVideoUrl(...args) {
      await db.update(post).set({ isPrivate: true }).where(eq(post.id, item.postId));
      return delivery.signedVideoUrl(...args);
    },
  };
  expect(await resolveVideoMedia(db, late, item.prefix + "master.m3u8", stranger.id)).toBeNull();
  await db.update(video).set({ state: "ready" }).where(eq(video.id, item.id));
  expect(
    await resolveVideoMedia(db, delivery, item.prefix + "master.m3u8", item.author.id),
  ).toBeNull();
});

/**
 * A video attached to a private message has no post — its playback gates on
 * the conversation's participants (issue #408), and on nobody else: a
 * message video never becomes public, whatever its conversation later does.
 */
it("gates a message video on the conversation's participants and never serves it publicly", async () => {
  const sender = await createTestUser();
  const recipient = await createTestUser();
  const stranger = await createTestUser();
  const [userAId, userBId] =
    sender.id < recipient.id ? [sender.id, recipient.id] : [recipient.id, sender.id];
  const conversationId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  const videoId = crypto.randomUUID();
  const setup = [
    db.insert(conversation).values({ id: conversationId, userAId, userBId }),
    db.insert(conversationParticipant).values([
      { conversationId, userId: sender.id, status: "active" },
      { conversationId, userId: recipient.id, status: "active" },
    ]),
    db.insert(message).values({ id: messageId, conversationId, senderId: sender.id, body: "" }),
    db.insert(video).values({
      id: videoId,
      authorId: sender.id,
      state: "published",
      streamCreatorId: `mytuums-test:${videoId}`,
      streamUid: videoId.replaceAll("-", ""),
      byteSize: 100,
      expiresAt: new Date(),
      ...videoPlaybackColumns({ width: 640, height: 360, duration: 4.5, captionLanguage: null }),
    }),
    db.insert(messageAttachment).values({
      messageId,
      kind: "video",
      mediaPath: `/media/videos/${videoId}/master.m3u8`,
      contentType: "application/vnd.apple.mpegurl",
      byteSize: 100,
      videoId,
    }),
  ];
  for (const query of setup) await query;
  const prefix = `videos/${videoId}/`;

  // Participants — both sides, whichever sent — read the manifest and poster.
  expect(await resolveVideoMedia(db, delivery, prefix + "master.m3u8", sender.id)).not.toBeNull();
  expect(await resolveVideoMedia(db, delivery, prefix + "cover.jpg", recipient.id)).not.toBeNull();
  // A stranger does not, and no anonymous viewer ever does.
  expect(await resolveVideoMedia(db, delivery, prefix + "master.m3u8", stranger.id)).toBeNull();
  expect(await resolveVideoMedia(db, delivery, prefix + "cover.jpg", null)).toBeNull();

  // Hiding the sender's side does not close the other side's read.
  await db
    .update(conversationParticipant)
    .set({ status: "hidden" })
    .where(eq(conversationParticipant.conversationId, conversationId));
  expect(
    await resolveVideoMedia(db, delivery, prefix + "master.m3u8", recipient.id),
  ).not.toBeNull();

  // A tombstoned message closes its media for participants too.
  await db.update(message).set({ deletedAt: new Date() }).where(eq(message.id, messageId));
  expect(await resolveVideoMedia(db, delivery, prefix + "master.m3u8", recipient.id)).toBeNull();
});

it("builds a bounded preview index whose image requests still pass through authorization", async () => {
  const item = await published();
  const result = await resolveVideoMedia(
    db,
    delivery,
    item.prefix + "previews.vtt",
    item.author.id,
  );
  if (!result || !("body" in result)) throw new Error("Expected preview VTT");
  expect(result.contentType).toBe("text/vtt");
  expect(result.body.match(/ --> /g)).toHaveLength(3);
  expect(result.body).toContain("00:00:04.000 --> 00:00:04.500");
  expect(result.body).toContain(`/media/${item.prefix}preview-4.jpg#xywh=0,0,160,90`);
  expect(result.body).not.toContain("signed-token");
  await db
    .update(video)
    .set(videoPlaybackColumns({ width: 640, height: 360, duration: 300, captionLanguage: null }))
    .where(eq(video.id, item.id));
  const longest = await resolveVideoMedia(
    db,
    delivery,
    item.prefix + "previews.vtt",
    item.author.id,
  );
  if (!longest || !("body" in longest)) throw new Error("Expected preview VTT");
  expect(longest.body.match(/ --> /g)).toHaveLength(150);
  expect(longest.body.length).toBeLessThan(100_000);
  expect(
    await resolveVideoMedia(db, delivery, item.prefix + "captions.vtt", item.author.id),
  ).toBeNull();
});

describe("post video resources, from the Postgres twin", () => {
  const tokenStream = (
    overrides: Partial<StreamService> = {},
  ): Pick<StreamService, "signedVideoUrl" | "readCaptions"> => ({
    signedVideoUrl: () => Promise.resolve("https://stream.example.test/token"),
    readCaptions: () => Promise.resolve("WEBVTT\n\n00:00.000 --> 00:01.000\nhello"),
    ...overrides,
  });

  it("gates every post resource on current visibility and never serves an unpublished video", async () => {
    const item = await published();
    const viewer = await createTestUser();
    const { prefix } = item;
    expect(await resolveVideoMedia(db, tokenStream(), `${prefix}master.m3u8`, viewer.id)).toEqual({
      url: "https://stream.example.test/token",
    });
    expect(
      await resolveVideoMedia(db, tokenStream(), `${prefix}cover.jpg`, viewer.id),
    ).toBeTruthy();
    expect(
      await resolveVideoMedia(db, tokenStream(), `${prefix}preview-0.jpg`, viewer.id),
    ).toBeTruthy();
    expect(
      await resolveVideoMedia(db, tokenStream(), `${prefix}preview-1.jpg`, viewer.id),
    ).toBeNull();
    const captions = await resolveVideoMedia(db, tokenStream(), `${prefix}captions.vtt`, viewer.id);
    expect(captions).toMatchObject({ contentType: "text/vtt" });

    await db.update(post).set({ removedAt: new Date() }).where(eq(post.authorId, item.author.id));
    expect(
      await resolveVideoMedia(db, tokenStream(), `${prefix}master.m3u8`, viewer.id),
    ).toBeNull();
    expect(
      await resolveVideoMedia(db, tokenStream(), `${prefix}master.m3u8`, item.author.id),
    ).toBeTruthy();

    const unpublished = await published();
    await db.update(video).set({ state: "ready" }).where(eq(video.id, unpublished.id));
    expect(
      await resolveVideoMedia(
        db,
        tokenStream(),
        `${unpublished.prefix}master.m3u8`,
        unpublished.author.id,
      ),
    ).toBeNull();
  });

  it("rechecks after the provider round-trip, so a block commits before the token is returned", async () => {
    const item = await published();
    const viewer = await createTestUser();
    let blocked = false;
    const observed: VideoMediaTiming[] = [];
    const result = await resolveVideoMedia(
      db,
      tokenStream({
        async signedVideoUrl() {
          if (!blocked) {
            await db.insert(userBlock).values({ blockerId: item.author.id, blockedId: viewer.id });
            blocked = true;
          }
          return "https://stream.example.test/token";
        },
      }),
      `${item.prefix}master.m3u8`,
      viewer.id,
      (timing) => observed.push(timing),
    );
    expect(result).toBeNull();
    expect(observed.at(-1)?.reauthorizeMs).toBeGreaterThanOrEqual(0);
  });

  it("builds a bounded preview index and refuses odd or past-duration preview times", async () => {
    const item = await published();
    const { prefix } = item;
    // Six seconds, so `preview-6` sits exactly AT the duration: the boundary
    // is `>=`, and a `>` would serve it.
    await db
      .update(video)
      .set(videoPlaybackColumns({ width: 640, height: 360, duration: 6, captionLanguage: "en" }))
      .where(eq(video.id, item.id));
    const previews = await resolveVideoMedia(
      db,
      tokenStream(),
      `${prefix}previews.vtt`,
      item.author.id,
    );
    expect(previews).toMatchObject({ contentType: "text/vtt" });
    if (previews && "body" in previews) {
      expect(previews.body).toContain("/media/videos/");
      expect(previews.body.split("-->").length).toBe(4);
    }
    expect(
      await resolveVideoMedia(db, tokenStream(), `${prefix}preview-4.jpg`, item.author.id),
    ).toBeTruthy();
    expect(
      await resolveVideoMedia(db, tokenStream(), `${prefix}preview-6.jpg`, item.author.id),
    ).toBeNull();
    expect(
      await resolveVideoMedia(db, tokenStream(), `${prefix}preview-03.jpg`, item.author.id),
    ).toBeNull();
    expect(
      await resolveVideoMedia(
        db,
        tokenStream(),
        `videos/${crypto.randomUUID()}/master.m3u8`,
        item.author.id,
      ),
    ).toBeNull();
  });
});
