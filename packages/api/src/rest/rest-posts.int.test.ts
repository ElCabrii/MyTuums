import {
  feedRankSnapshot,
  jobIntent,
  linkCard,
  post,
  postAttachment,
  postBookmark,
  postLike,
  postRepost,
  user,
  video,
} from "@my-tuums/db/schema";
import { eq } from "drizzle-orm";
import { beforeEach, expect, it } from "vitest";
import type { z } from "zod";
import { THREAD_REPLY_BRANCH_INITIAL_SIZE } from "../constants.js";
import type { ApiServices } from "../context.js";
import { createJobDispatcher } from "../jobs.js";
import { api } from "../testing/api.js";
import { blockUser } from "../moderation.js";
import { RATE_LIMITS } from "../rate-limit.js";
import { createRateLimiter } from "../testing/rate-limiter.js";
import { createStreamService } from "../stream.js";
import {
  anonContext,
  contextFor,
  createTestUser,
  seedPosts,
  sessionHeaders,
  testStorageObjects,
  truncateAll,
  type TestUser,
} from "../testing/harness.js";
import { fillProfile } from "../testing/rest.js";
import { auth, db, webOrigin } from "../testing/runtime.js";
import { createVideoUploads } from "../video-uploads.js";
import { restErrorSchema } from "./contract.js";
import {
  bookmarkedPostPageSchema,
  bookmarkResultSchema,
  createPostResultSchema,
  deletePostResultSchema,
  editPostResultSchema,
  likeResultSchema,
  linkCardResultSchema,
  postPageSchema,
  postRoutes,
  rankedPostPageSchema,
  replyPageSchema,
  repostResultSchema,
  threadSchema,
} from "./posts/contract.js";
import { createRestApp } from "./server.js";

const app = createRestApp();
const posts = "/api/v1/posts";
const links = "/api/v1/link-cards";
const snapshots = "/api/v1/feeds/global/snapshots";

function send(
  path: string,
  init: RequestInit = {},
  account?: TestUser,
  overrides?: Partial<ApiServices>,
) {
  const headers = account ? sessionHeaders(account) : new Headers();
  new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  return app.fetch(new Request(webOrigin + path, { ...init, headers }), {
    services: { ...anonContext, ...overrides },
    getSession: (requestHeaders) => auth.api.getSession({ headers: requestHeaders }),
    requestId: "rest-posts-test",
    observe: () => undefined,
  });
}

function json(method: string, body: Record<string, string | number>): RequestInit {
  return { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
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
  return expect(restErrorSchema.parse(await response.json()).error).toMatchObject({ code });
}

function form(content: string, fields: Record<string, string> = {}, files: File[] = []) {
  const data = new FormData();
  data.set("content", content);
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  for (const file of files) data.append("attachments", file);
  return data;
}

function png(name: string) {
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGP4y8AARAwQCgAfrgP19hgqWQAAAABJRU5ErkJggg==",
    "base64",
  );
  return new File([bytes], name, { type: "image/png" });
}

type Card = Awaited<ReturnType<typeof fillProfile>>["card"];

/** What the wire shows of a stored post that nobody reacted to, replied to or moderated. */
async function plainPost(id: string, author: Card) {
  const [row] = await db.select().from(post).where(eq(post.id, id));
  return {
    id,
    content: row.content,
    removed: false,
    deleted: false,
    removedReason: null,
    unavailable: false,
    accountDeleted: false,
    private: false,
    createdAt: row.createdAt.toISOString(),
    editedAt: row.editedAt?.toISOString() ?? null,
    parentId: row.parentId,
    quotedPostId: row.quotedPostId,
    attachments: [],
    matchCard: null,
    cs2MatchCard: null,
    dota2MatchCard: null,
    steamGameCard: null,
    author,
    likeCount: 0,
    replyCount: 0,
    repostCount: 0,
    viewerHasLiked: false,
    viewerHasReposted: false,
    viewerHasBookmarked: false,
    repostedBy: null,
    parent: null,
    parentPrivate: false,
    quoted: null,
    quotedPrivate: false,
  };
}

/** The preview of an intact, short parent on its reply. */
const parentOf = ({ id, content, author }: { id: string; content: string; author: Card }) => ({
  id,
  excerpt: content,
  truncated: false,
  removed: false,
  author,
});

beforeEach(truncateAll);

it("a post carries every field of the contract in a thread, its replies, shares and bookmarks", async () => {
  const [author, viewer, third] = [
    await createTestUser({ name: "Author" }),
    await createTestUser({ name: "Viewer" }),
    await createTestUser({ name: "Third" }),
  ];
  const [authorCard, viewerCard, thirdCard] = [
    (await fillProfile(author)).card,
    (await fillProfile(viewer)).card,
    (await fillProfile(third)).card,
  ];

  // `quoted` holds a video; `root` quotes it and holds an image; `removed` is the viewer's own;
  // `reply` answers `root` and quotes `removed`; `nested` answers `reply`.
  const [quoted] = await seedPosts(third.id, 1);
  const [root] = await seedPosts(author.id, 1);
  const [removed] = await seedPosts(viewer.id, 1);
  const [reply] = await seedPosts(viewer.id, 1, { parentId: root.id });
  const [nested] = await seedPosts(author.id, 1, { parentId: reply.id });
  await db
    .update(post)
    .set({ quotedPostId: quoted.id, editedAt: new Date(Date.UTC(2026, 0, 2)) })
    .where(eq(post.id, root.id));
  await db.update(post).set({ quotedPostId: removed.id }).where(eq(post.id, reply.id));
  await db
    .update(post)
    .set({ removedAt: new Date(), removedReason: "spam" })
    .where(eq(post.id, removed.id));

  const videoId = crypto.randomUUID();
  await db.insert(video).values({
    id: videoId,
    authorId: third.id,
    postId: quoted.id,
    state: "published",
    byteSize: 9,
    streamCreatorId: `test:${videoId}`,
    streamUid: videoId,
    playbackWidth: 640,
    playbackHeight: 360,
    playbackDurationSeconds: 12.5,
    playbackCaptionLanguage: "fr",
    expiresAt: new Date(),
  });
  const image = {
    id: crypto.randomUUID(),
    position: 1,
    contentType: "image/png",
    byteSize: 12,
    width: 3,
    height: 4,
  };
  const clip = {
    id: crypto.randomUUID(),
    position: 0,
    contentType: "application/vnd.apple.mpegurl",
    byteSize: 9,
    width: 640,
    height: 360,
  };
  const [imageUrl, folder] = [`/media/posts/${image.id}.png`, `/media/posts/${videoId}`];
  await db.insert(postAttachment).values([
    { ...image, postId: root.id, mediaPath: imageUrl },
    { ...clip, postId: quoted.id, mediaPath: `${folder}/master.m3u8`, videoId },
  ]);

  await db
    .insert(postLike)
    .values([author, viewer, third].map(({ id }) => ({ postId: root.id, userId: id })));
  const [{ createdAt: repostedAt }] = await db
    .insert(postRepost)
    .values([viewer, third].map(({ id }) => ({ postId: root.id, userId: id })))
    .returning();
  const [{ createdAt: bookmarkedAt }] = await db
    .insert(postBookmark)
    .values({ postId: root.id, userId: viewer.id })
    .returning();

  const plainRoot = await plainPost(root.id, authorCard);
  const wiredRoot = {
    ...plainRoot,
    attachments: [{ ...image, url: imageUrl }],
    likeCount: 3,
    replyCount: 1,
    repostCount: 2,
    viewerHasLiked: true,
    viewerHasReposted: true,
    viewerHasBookmarked: true,
    quoted: {
      id: quoted.id,
      content: (await plainPost(quoted.id, thirdCard)).content,
      removed: false,
      deleted: false,
      removedReason: null,
      attachments: [
        {
          ...clip,
          url: `${folder}/master.m3u8`,
          video: {
            duration: 12.5,
            posterUrl: `${folder}/cover.jpg`,
            previewUrl: `${folder}/previews.vtt`,
            captionUrl: `${folder}/captions.vtt`,
            captionLanguage: "fr",
          },
        },
      ],
      matchCard: null,
      cs2MatchCard: null,
      dota2MatchCard: null,
      steamGameCard: null,
      author: thirdCard,
    },
  };
  // Its author reads why a post was removed, on the post and where it is quoted.
  const tombstone = { content: null, removed: true, removedReason: "spam" };
  const plainReply = await plainPost(reply.id, viewerCard);
  const wiredReply = {
    ...plainReply,
    replyCount: 1,
    parent: parentOf(plainRoot),
    quoted: {
      ...tombstone,
      id: removed.id,
      deleted: false,
      attachments: [],
      matchCard: null,
      cs2MatchCard: null,
      dota2MatchCard: null,
      steamGameCard: null,
      author: viewerCard,
    },
  };
  const wiredNested = {
    ...(await plainPost(nested.id, authorCard)),
    parent: parentOf(plainReply),
  };

  const thread = (id: string) => success(send(`${posts}/${id}`, {}, viewer), threadSchema);
  expect(await thread(reply.id)).toEqual({
    post: wiredReply,
    ancestors: [wiredRoot],
    truncated: false,
    gameMentions: {},
  });
  expect((await thread(removed.id)).post).toEqual({
    ...(await plainPost(removed.id, viewerCard)),
    ...tombstone,
  });

  const page = { nextCursor: null, gameMentions: {}, ranking: null };
  expect(await success(send(`${posts}/${root.id}/replies`, {}, viewer), replyPageSchema)).toEqual({
    ...page,
    items: [wiredReply],
    continuations: [{ rootPostId: reply.id, items: [wiredNested], nextCursor: null }],
  });
  expect(
    await success(send(`/api/v1/users/${viewer.id}/posts?kind=shares`, {}, viewer), postPageSchema),
  ).toEqual({
    ...page,
    // Their reposts, and their own quotes.
    items: [
      { ...wiredRoot, repostedBy: { ...viewerCard, repostedAt: repostedAt.toISOString() } },
      wiredReply,
    ],
  });
  expect(await success(send("/api/v1/me/bookmarks", {}, viewer), bookmarkedPostPageSchema)).toEqual(
    { ...page, items: [{ ...wiredRoot, bookmarkedAt: bookmarkedAt.toISOString() }] },
  );
});

it("keeps the signed-out inventory to thread, direct replies, continuations and cached link cards", async () => {
  const author = await createTestUser();
  const { card } = await fillProfile(author);
  const [root] = await seedPosts(author.id, 1);
  const [reply] = await seedPosts(author.id, 1, { parentId: root.id });
  const allowed = new Set([
    "getPostThread",
    "listPostReplies",
    "listReplyContinuation",
    "getLinkCard",
  ]);

  for (const route of postRoutes) {
    if (route.operationId && allowed.has(route.operationId)) continue;
    const path = route.path
      .replace("{postId}", root.id)
      .replace("{userId}", author.id)
      .replace("{feed}", "global");
    await failure(send(path, { method: route.method.toUpperCase() }), 401, "UNAUTHORIZED");
  }

  const wiredRoot = await plainPost(root.id, card);
  expect(await success(send(`${posts}/${root.id}`), threadSchema)).toEqual({
    post: { ...wiredRoot, replyCount: 1 },
    ancestors: [],
    truncated: false,
    gameMentions: {},
  });
  expect(await success(send(`${posts}/${root.id}/replies?limit=1`), replyPageSchema)).toEqual({
    items: [{ ...(await plainPost(reply.id, card)), parent: parentOf(wiredRoot) }],
    nextCursor: null,
    gameMentions: {},
    ranking: null,
    continuations: [],
  });
  expect(await success(send(`${posts}/${reply.id}/replies/continuation`), postPageSchema)).toEqual({
    items: [],
    nextCursor: null,
    gameMentions: {},
    ranking: null,
  });
  expect(
    await success(send(`${links}?url=https%3A%2F%2Fexample.test`), linkCardResultSchema),
  ).toEqual({ card: null });
});

it("preserves per-viewer hiding, nested reply pages, profile shares and bookmark dates", async () => {
  const [author, viewer, hidden] = await Promise.all([
    createTestUser(),
    createTestUser(),
    createTestUser(),
  ]);
  const [root] = await seedPosts(author.id, 1);
  const [reply] = await seedPosts(viewer.id, 1, { parentId: root.id });
  const [{ id: hiddenId }] = await seedPosts(hidden.id, 1, { parentId: root.id });
  const context = contextFor(viewer);
  await blockUser(db, viewer.id, hidden.id);
  const branch = [reply.id];
  for (let index = 0; index <= THREAD_REPLY_BRANCH_INITIAL_SIZE; index += 1) {
    const [branchReply] = await seedPosts(index % 2 === 0 ? author.id : viewer.id, 1, {
      parentId: branch.at(-1),
    });
    branch.push(branchReply.id);
  }
  const replies = await success(send(`${posts}/${root.id}/replies`, {}, viewer), replyPageSchema);
  expect(replies.items.map((item) => item.id)).toEqual([reply.id]);
  // The branch under the reply, one post short: that one is on the continuation page.
  expect(replies.continuations).toMatchObject([
    { items: branch.slice(1, -1).map((id) => ({ id })) },
  ]);
  const cursor = replies.continuations?.[0]?.nextCursor;
  expect(cursor).toBeTruthy();
  const continuation = await success(
    send(
      `${posts}/${reply.id}/replies/continuation?${new URLSearchParams({ cursor: cursor ?? "" }).toString()}`,
      {},
      viewer,
    ),
    postPageSchema,
  );
  expect(continuation).toMatchObject({ items: [{ id: branch.at(-1) }], nextCursor: null });
  await failure(send(`${posts}/${hiddenId}`, {}, viewer), 404, "NOT_FOUND");
  await db.update(user).set({ isPrivate: true }).where(eq(user.id, hidden.id));
  await failure(send(`${posts}/${hiddenId}`), 404, "NOT_FOUND");

  await api.post.repost(context, { postId: root.id });
  await api.post.bookmark(context, { postId: root.id });
  const shares = await success(
    send(`/api/v1/users/${viewer.id}/posts?kind=shares`, {}, viewer),
    postPageSchema,
  );
  expect(shares).toMatchObject({
    items: [{ id: root.id, repostedBy: { id: viewer.id } }],
    nextCursor: null,
  });
  const bookmarks = await success(
    send("/api/v1/me/bookmarks", {}, viewer),
    bookmarkedPostPageSchema,
  );
  const [saved] = await db.select().from(postBookmark);
  expect(bookmarks).toMatchObject({
    items: [{ id: root.id, bookmarkedAt: saved.createdAt.toISOString() }],
    nextCursor: null,
  });
  for (const feed of ["global", "following"] as const) {
    expect(
      await success(send(`/api/v1/feeds/${feed}?limit=1`, {}, viewer), postPageSchema),
    ).toMatchObject({ items: [{ id: root.id }] });
  }
});

it("walks one ranked snapshot by cursor, and GET never builds or changes it", async () => {
  const [viewer, author] = await Promise.all([createTestUser(), createTestUser()]);
  const { card } = await fillProfile(author);
  const seeded = (await seedPosts(author.id, 3)).map(({ id }) => id);
  const first = await success(
    send(snapshots, json("POST", { limit: 1 }), viewer),
    rankedPostPageSchema,
  );
  expect(first.nextCursor).toBeTruthy();
  const snapshotId = first.ranking?.snapshotId;
  expect(snapshotId).toBeTruthy();
  const original = await db.select().from(feedRankSnapshot);
  expect(original).toHaveLength(1);
  expect(first.ranking).toEqual({
    snapshotId: original[0].id,
    expiresAt: original[0].expiresAt.toISOString(),
    hasInterests: false,
    suggestions: [{ ...card, viewerIsFollowing: false, hasRequested: false }],
  });
  const originalQuery = new URLSearchParams({ limit: "1", snapshotId: snapshotId ?? "" });
  expect(
    await success(
      send(`${snapshots}?${originalQuery.toString()}`, {}, viewer),
      rankedPostPageSchema,
    ),
  ).toEqual(first);
  const cursor = first.nextCursor ?? "";
  const query = new URLSearchParams({ limit: "1", cursor });
  const second = await success(
    send(`${snapshots}?${query.toString()}`, {}, viewer),
    rankedPostPageSchema,
  );
  expect(second.ranking?.snapshotId).toBe(snapshotId);
  const last = new URLSearchParams({ limit: "1", cursor: second.nextCursor ?? "" });
  const third = await success(
    send(`${snapshots}?${last.toString()}`, {}, viewer),
    rankedPostPageSchema,
  );
  expect(third.nextCursor).toBeNull();
  // The three pages hold the three posts, one each.
  const pages = [first, second, third].map(({ items }) => items.map(({ id }) => id));
  expect(pages.map((ids) => ids.length)).toEqual([1, 1, 1]);
  expect(pages.flat().sort()).toEqual(seeded.sort());
  await failure(send(`${snapshots}?${query.toString()}`, {}, author), 400, "BAD_REQUEST");
  await failure(send(`${snapshots}?${query.toString()}&q=other`, {}, viewer), 400, "BAD_REQUEST");
  await failure(send(snapshots, {}, viewer), 400, "BAD_REQUEST");
  expect(await db.select().from(feedRankSnapshot)).toEqual(original);
  expect(
    await success(send("/api/v1/feeds/global?q=foo%00bar", {}, viewer), postPageSchema),
  ).toEqual({ items: [], nextCursor: null, gameMentions: {}, ranking: null });
});

it("refuses to build ranked feeds past their own budget, while the feeds still read", async () => {
  const viewer = await createTestUser();
  const rateLimiter = createRateLimiter();
  const policy = RATE_LIMITS.feedSnapshot;
  for (let i = 1; i < policy.limit; i += 1)
    await rateLimiter.consume(`${policy.name}:user:${viewer.id}`, policy);
  const build = () => send(snapshots, json("POST", { limit: 1 }), viewer, { rateLimiter });

  const { ranking } = await success(build(), rankedPostPageSchema);
  await failure(build(), 429, "TOO_MANY_REQUESTS");

  const resume = `${snapshots}?snapshotId=${ranking?.snapshotId}`;
  await success(send(resume, {}, viewer, { rateLimiter }), rankedPostPageSchema);
  await success(send("/api/v1/feeds/global", {}, viewer, { rateLimiter }), postPageSchema);
});

it("publishes repeated multipart attachments in order, and edit and delete keep legacy results", async () => {
  const [author, viewer] = await Promise.all([createTestUser(), createTestUser()]);
  const [root] = await seedPosts(author.id, 1);
  const files = [png("first.png"), png("second.png")];
  const body = form(" ", { parentId: root.id, isPrivate: "true" }, files);
  const created = await success(
    send(posts, { method: "POST", body }, author),
    createPostResultSchema,
  );
  expect(created).toMatchObject({ content: "", parentId: root.id, quotedPostId: null });
  expect(created.attachments.map(({ position }) => position)).toEqual([0, 1]);
  expect(testStorageObjects.size).toBe(2);
  await failure(send(`${posts}/${created.id}`, {}, viewer), 404, "NOT_FOUND");
  await failure(
    send(
      posts,
      { method: "POST", body: form("hidden quote", { quotedPostId: created.id }) },
      viewer,
    ),
    404,
    "NOT_FOUND",
  );
  const path = `${posts}/${created.id}`;
  const stored = async () => (await db.select().from(post).where(eq(post.id, created.id)))[0];
  // Sending either again changes nothing and answers the same.
  for (const content of [" edited ", "edited"]) {
    const edit = await success(
      send(path, json("PATCH", { content }), author),
      editPostResultSchema,
    );
    const { editedAt } = await stored();
    expect(editedAt).not.toBeNull();
    expect(edit).toEqual({
      postId: created.id,
      content: "edited",
      editedAt: editedAt?.toISOString(),
    });
  }
  const deletion = await success(send(path, { method: "DELETE" }, author), deletePostResultSchema);
  const { deletedAt } = await stored();
  expect(deletedAt).not.toBeNull();
  expect(deletion).toEqual({ postId: created.id, deletedAt: deletedAt?.toISOString() });
  expect(await success(send(path, { method: "DELETE" }, author), deletePostResultSchema)).toEqual(
    deletion,
  );
  expect(testStorageObjects.size).toBe(0);
});

it("validates a single file as bytes and refuses malformed submissions before writing", async () => {
  const account = await createTestUser();
  // Kotlin's generated client sends these empty parts for the options left out.
  const unset = { parentId: "", quotedPostId: "", videoId: "", isPrivate: "" };
  const single = await success(
    send(posts, { method: "POST", body: form("", unset, [png("single.png")]) }, account),
    createPostResultSchema,
  );
  expect(single.attachments).toHaveLength(1);
  for (const body of [
    form("text", {}, [new File(["not an image"], "image.png", { type: "image/png" })]),
    form("text", { videoId: crypto.randomUUID() }, [png("image.png")]),
    form("text", { parentId: single.id, quotedPostId: single.id }),
    form("text", { captions: "obsolete" }),
    form(""),
    form("\u0000"),
  ]) {
    await failure(send(posts, { method: "POST", body }, account), 400, "BAD_REQUEST");
  }
  expect(await db.select({ id: post.id }).from(post)).toEqual([{ id: single.id }]);
  expect(testStorageObjects.size).toBe(1);
});

it("hands video-only multipart to the existing pending Workflow without publishing a post", async () => {
  const author = await createTestUser();
  const videoId = crypto.randomUUID();
  await db.insert(video).values({
    id: videoId,
    authorId: author.id,
    state: "uploaded",
    byteSize: 1,
    streamCreatorId: `local:${videoId}`,
    expiresAt: new Date(Date.now() + 60_000),
  });
  const unreachable = () => {
    throw new Error("No Stream request should run during submission.");
  };
  const stream = createStreamService({
    binding: { video: unreachable },
    accountId: "a".repeat(32),
    apiToken: "test",
    namespace: "local",
    fetch: unreachable,
  });
  const videoUploads = createVideoUploads(db, stream, createJobDispatcher(db, {}));
  const result = await success(
    send(posts, { method: "POST", body: form("", { videoId }) }, author, { videoUploads }),
    createPostResultSchema,
  );
  expect(result).toMatchObject({ videoId, status: "pending", attachments: [] });
  expect(await db.select().from(jobIntent).where(eq(jobIntent.entityId, videoId))).toMatchObject([
    { id: `video-${videoId}`, kind: "video" },
  ]);
  await failure(send(`${posts}/${result.id}`, {}, author), 404, "NOT_FOUND");
});

it("answers idempotent reaction responses and spends the like bucket", async () => {
  const [author, viewer] = await Promise.all([createTestUser(), createTestUser()]);
  const [{ id: postId }] = await seedPosts(author.id, 1);
  const path = `${posts}/${postId}`;
  for (const [suffix, schema, method, state] of [
    ["likes", likeResultSchema, "PUT", { likeCount: 1, viewerHasLiked: true }],
    ["likes", likeResultSchema, "DELETE", { likeCount: 0, viewerHasLiked: false }],
    ["reposts", repostResultSchema, "PUT", { repostCount: 1, viewerHasReposted: true }],
    ["reposts", repostResultSchema, "DELETE", { repostCount: 0, viewerHasReposted: false }],
    ["bookmarks", bookmarkResultSchema, "PUT", { viewerHasBookmarked: true }],
    ["bookmarks", bookmarkResultSchema, "DELETE", { viewerHasBookmarked: false }],
  ] as const) {
    for (let repeat = 0; repeat < 2; repeat += 1) {
      expect(
        await success(send(`${path}/${suffix}`, { method }, viewer), schema),
        `${method} ${suffix}`,
      ).toEqual({ postId, ...state });
    }
  }

  const rateLimiter = createRateLimiter();
  const policy = RATE_LIMITS.like;
  for (let i = 1; i < policy.limit; i += 1)
    await rateLimiter.consume(`${policy.name}:user:${viewer.id}`, policy);
  await success(
    send(`${path}/likes`, { method: "PUT" }, viewer, { rateLimiter }),
    likeResultSchema,
  );
  await failure(
    send(`${path}/likes`, { method: "DELETE" }, viewer, { rateLimiter }),
    429,
    "TOO_MANY_REQUESTS",
  );
});

it("only resolves a link on authenticated same-origin POST; GET reads the cache even in maintenance", async () => {
  const account = await createTestUser();
  const url = "https://example.test/article";
  const read = `${links}?${new URLSearchParams({ url }).toString()}`;
  let fetched = 0;
  const linkTransport = {
    lookup: () => Promise.resolve(["93.184.216.34"]),
    fetch: () => {
      fetched += 1;
      return Promise.resolve(
        new Response('<html><head><meta property="og:title" content="Article"></head></html>', {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      );
    },
  };
  const services = { linkTransport };
  expect(await success(send(read, {}, account, services), linkCardResultSchema)).toEqual({
    card: null,
  });
  expect(fetched).toBe(0);
  const link = await success(
    send(links, json("POST", { url }), account, services),
    linkCardResultSchema,
  );
  const [{ fetchedAt }] = await db.select().from(linkCard);
  expect(link.card).toEqual({
    url,
    domain: "example.test",
    title: "Article",
    description: null,
    imageUrl: null,
    fetchedAt: fetchedAt.toISOString(),
  });
  expect(fetched).toBe(1);
  expect(
    await success(
      send(read, {}, undefined, { ...services, writesBlocked: true }),
      linkCardResultSchema,
    ),
  ).toEqual(link);
  await failure(
    send(links, json("POST", { url }), account, { ...services, writesBlocked: true }),
    503,
    "SERVICE_UNAVAILABLE",
  );
  expect(fetched).toBe(1);

  const write = { method: "POST", body: form("Post"), headers: { origin: "https://other.test" } };
  await failure(send(posts, write, account), 403, "FORBIDDEN");
  await db
    .update(user)
    .set({ legalAcceptedAt: null, legalVersion: null })
    .where(eq(user.id, account.id));
  await failure(send(read, {}, account, services), 403, "FORBIDDEN");
  await failure(send(posts, { method: "POST", body: form("Post") }, account), 403, "FORBIDDEN");
  expect(await db.select().from(post)).toEqual([]);
});

it("repeats PUT and DELETE reactions without drift, creates quotes, and refuses a NUL edit", async () => {
  const [author, viewer] = await Promise.all([createTestUser(), createTestUser()]);
  const [{ id: postId }] = await seedPosts(author.id, 1);
  for (const [suffix, schema, count] of [
    ["likes", likeResultSchema, "likeCount"],
    ["reposts", repostResultSchema, "repostCount"],
  ] as const) {
    const path = `${posts}/${postId}/${suffix}`;
    const [first, again] = [
      await success(send(path, { method: "PUT" }, viewer), schema),
      await success(send(path, { method: "PUT" }, viewer), schema),
    ];
    expect(again).toEqual(first);
    expect(first).toMatchObject({ [count]: 1 });
    const [removed, removedAgain] = [
      await success(send(path, { method: "DELETE" }, viewer), schema),
      await success(send(path, { method: "DELETE" }, viewer), schema),
    ];
    expect(removedAgain).toEqual(removed);
    expect(removed).toMatchObject({ [count]: 0 });
  }

  const quote = await success(
    send(posts, { method: "POST", body: form("quoting", { quotedPostId: postId }) }, viewer),
    createPostResultSchema,
  );
  expect(quote).toMatchObject({ quotedPostId: postId, parentId: null });
  await failure(
    send(`${posts}/${quote.id}`, json("PATCH", { content: "bad\u0000text" }), viewer),
    400,
    "BAD_REQUEST",
  );
  await failure(
    send(`${posts}/${quote.id}`, json("PATCH", { content: "stolen" }), author),
    403,
    "FORBIDDEN",
  );
});

it("refuses writes from a user whose ban is in force (a deliberate refusal) but still lets them read", async () => {
  const [banned, author] = await Promise.all([createTestUser(), createTestUser()]);
  const [{ id: postId }] = await seedPosts(author.id, 1);
  await db.update(user).set({ banned: true, banExpires: null }).where(eq(user.id, banned.id));
  const message = "Your account is banned.";

  for (const [path, init] of [
    [posts, { method: "POST", body: form("hello") }],
    [`${posts}/${postId}/likes`, { method: "PUT" }],
  ] as const) {
    const response = await send(path, init, banned);
    expect(response.status, path).toBe(403);
    expect(restErrorSchema.parse(await response.json()).error).toMatchObject({
      code: "FORBIDDEN",
      message,
    });
  }
  expect(await db.select({ id: post.id }).from(post)).toEqual([{ id: postId }]);

  await success(send(`${posts}/${postId}`, {}, banned), threadSchema);
  await success(send("/api/v1/feeds/global", {}, banned), postPageSchema);
  await success(send("/api/v1/me/bookmarks", {}, banned), bookmarkedPostPageSchema);
});
