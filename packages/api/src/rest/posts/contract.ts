import { createRoute, z } from "@hono/zod-openapi";
import type { ValidationTargets } from "hono";
import {
  CURSOR_ID_MAX_LENGTH,
  POST_ATTACHMENT_MAX_COUNT,
  POST_PAGE_SIZE,
  POST_PAGE_SIZE_MAX,
} from "../../constants.js";
import {
  checkPostCreate,
  createPostFields,
  linkCardInput,
  postContent,
  postFeedFilters,
  postFiles,
  postKind,
  postListPageInput,
} from "../../post-input.js";
import {
  postCs2MatchCardSchema,
  postDota2MatchCardSchema,
  postMatchCardSchema,
} from "../match-card.js";
import { postSteamGameCardSchema } from "../steam-game-card.js";
import { errorResponse, gameMentionsSchema, isoDateTime, jsonResponse, pageOf } from "../schema.js";
import { userCardSchema } from "../user-card.js";

/** A parent, quoted or reposting author: the card, but a deleted account has no name. */
const previewAuthor = userCardSchema.extend({ name: z.string().nullable() });

export const postAttachmentSchema = z.object({
  id: z.string(),
  url: z.string(),
  position: z.number().int(),
  contentType: z.string(),
  byteSize: z.number().int(),
  width: z.number().int(),
  height: z.number().int(),
  video: z
    .object({
      duration: z.number().nullable(),
      posterUrl: z.string(),
      previewUrl: z.string(),
      captionUrl: z.string().nullable(),
      captionLanguage: z.string().nullable(),
    })
    .optional(),
});

const postFields = z.object({
  id: z.string(),
  content: z.string().nullable(),
  removed: z.boolean(),
  deleted: z.boolean(),
  removedReason: z.string().nullable(),
  unavailable: z.boolean(),
  /** The author's account was deleted; the post survives only as a "Deleted post" for its replies. */
  accountDeleted: z.boolean(),
  private: z.boolean(),
  createdAt: isoDateTime,
  editedAt: isoDateTime.nullable(),
  parentId: z.string().nullable(),
  quotedPostId: z.string().nullable(),
  attachments: z.array(postAttachmentSchema),
  /** The Riot match the post shows. It goes away before the post does: see `docs/product.md`. */
  matchCard: postMatchCardSchema.nullable(),
  /** The CS2 match the post shows, never beside a Riot one or a Steam game, and gone under the same rules. */
  cs2MatchCard: postCs2MatchCardSchema.nullable(),
  /** The Dota 2 match the post shows, never beside another card. It also goes when its owner turns Dota 2 off. */
  dota2MatchCard: postDota2MatchCardSchema.nullable(),
  /** The Steam game the post shows, never beside a match. It goes with an unlink, and the post stays. */
  steamGameCard: postSteamGameCardSchema.nullable(),
  author: userCardSchema,
  likeCount: z.number().int(),
  replyCount: z.number().int(),
  repostCount: z.number().int(),
  viewerHasLiked: z.boolean(),
  viewerHasReposted: z.boolean(),
  viewerHasBookmarked: z.boolean(),
  repostedBy: z.null().openapi({ type: "null" }),
});

export const searchPostItemSchema = postFields.extend({
  parent: z
    .object({
      id: z.string(),
      excerpt: z.string().nullable(),
      truncated: z.boolean(),
      removed: z.boolean(),
      author: previewAuthor,
    })
    .nullable(),
  parentPrivate: z.boolean(),
  quoted: z
    .object({
      id: z.string(),
      content: z.string().nullable(),
      removed: z.boolean(),
      deleted: z.boolean(),
      removedReason: z.string().nullable(),
      attachments: z.array(postAttachmentSchema),
      matchCard: postMatchCardSchema.nullable(),
      cs2MatchCard: postCs2MatchCardSchema.nullable(),
      dota2MatchCard: postDota2MatchCardSchema.nullable(),
      steamGameCard: postSteamGameCardSchema.nullable(),
      author: previewAuthor,
    })
    .nullable(),
  quotedPrivate: z.boolean(),
});

const postItem = searchPostItemSchema.extend({
  repostedBy: previewAuthor.extend({ repostedAt: isoDateTime }).nullable(),
});
export const postItemSchema = postItem.openapi("PostItem");

const ranking = z
  .object({
    snapshotId: z.string(),
    expiresAt: isoDateTime,
    hasInterests: z.boolean(),
    suggestions: z.array(
      userCardSchema.extend({ viewerIsFollowing: z.boolean(), hasRequested: z.boolean() }),
    ),
  })
  .nullable();

const postPage = pageOf(postItemSchema).extend({
  gameMentions: gameMentionsSchema,
  ranking: z.null().openapi({ type: "null" }),
});
export const postPageSchema = postPage.openapi("PostPage");
export const rankedPostPageSchema = postPage.extend({ ranking }).openapi("RankedPostPage");
export const bookmarkedPostPageSchema = postPage
  .extend({
    items: z.array(postItem.extend({ bookmarkedAt: isoDateTime }).openapi("BookmarkedPost")),
  })
  .openapi("BookmarkedPostPage");
export const replyPageSchema = postPage
  .extend({
    continuations: z.array(pageOf(postItemSchema).extend({ rootPostId: z.string() })).optional(),
  })
  .openapi("PostReplyPage");

export const threadSchema = z.object({
  post: postItemSchema,
  ancestors: z.array(postItemSchema),
  truncated: z.boolean(),
  gameMentions: gameMentionsSchema,
});

const linkCardSchema = z.object({
  url: z.string(),
  domain: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  imageUrl: z.string().nullable(),
  fetchedAt: isoDateTime,
});
export const linkCardResultSchema = z.object({ card: linkCardSchema.nullable() });

const created = postFields.extend({
  content: z.string(),
  editedAt: z.null().openapi({ type: "null" }),
});
export const createPostResultSchema = z.union([
  created
    .extend({ videoId: z.string(), status: z.enum(["published", "pending"]) })
    .openapi("SubmittedVideoPost"),
  created.openapi("CreatedPost"),
]);

export const editPostResultSchema = z.object({
  postId: z.string(),
  content: z.string(),
  editedAt: isoDateTime.nullable(),
});
export const deletePostResultSchema = z.object({ postId: z.string(), deletedAt: isoDateTime });
export const likeResultSchema = z.object({
  postId: z.string(),
  likeCount: z.number().int(),
  viewerHasLiked: z.boolean(),
});
export const repostResultSchema = z.object({
  postId: z.string(),
  repostCount: z.number().int(),
  viewerHasReposted: z.boolean(),
});
export const bookmarkResultSchema = z.object({
  postId: z.string(),
  viewerHasBookmarked: z.boolean(),
});

const page = z.object({
  cursor: postListPageInput.cursor,
  limit: z.coerce.number().int().min(1).max(POST_PAGE_SIZE_MAX).default(POST_PAGE_SIZE),
});
const rankParams = z.object({ feed: z.enum(["global", "following", "discover"]) });
const feedParams = z.object({ feed: z.enum(["global", "following"]) });
const postIdParam = z.object({ postId: z.uuid() });
const userIdParam = z.object({ userId: z.string().min(1).max(CURSOR_ID_MAX_LENGTH) });
const booleanText = z
  .stringbool({ truthy: ["true"], falsy: ["false"] })
  .openapi({ type: "boolean" });
const feedQuery = page
  .extend({
    ...postFeedFilters,
    includeReplies: booleanText.optional(),
    kind: postKind.exclude(["shares"]).optional(),
  })
  .refine(
    (input) => !(input.q || input.gameSlug) || (!input.includeReplies && !input.kind),
    "Discover filters apply to the top-level feeds only.",
  );
const rankStart = z.object({ limit: postListPageInput.limit, ...postFeedFilters });
const rankRead = page
  .extend({
    ...postFeedFilters,
    snapshotId: z.uuid().optional(),
  })
  .refine(({ cursor, snapshotId }) => Boolean(cursor || snapshotId), {
    error: "A ranked page requires a cursor or snapshot id.",
  });

/**
 * Reads an empty text part as an absent one, except for `text`, the part people
 * write. Kotlin's generated client sends an empty part for every unset option.
 * Without a form, the OpenAPI generator is asking whether one is required.
 */
export const withoutEmptyParts =
  (text: string) => (form: ValidationTargets["form"] | null | undefined) =>
    Object.fromEntries(
      Object.entries(form ?? {}).filter(([name, part]) => part !== "" || name === text),
    );

const createForm = z.preprocess(
  withoutEmptyParts("content"),
  z
    .strictObject({
      ...createPostFields,
      attachments: z
        .preprocess((value) => (value instanceof File ? [value] : value), postFiles)
        .default([])
        .openapi({
          type: "array",
          items: { type: "string", format: "binary" },
          maxItems: POST_ATTACHMENT_MAX_COUNT,
          description: "Ordered files, each sent as a separate attachments part.",
        }),
      isPrivate: booleanText.optional(),
    })
    .superRefine(checkPostCreate),
);

const tags = ["posts"];
const readErrors = {
  400: errorResponse("Invalid input or cursor"),
  403: errorResponse("Legal consent or onboarding required"),
  429: errorResponse("Rate limited"),
};
const memberErrors = { ...readErrors, 401: errorResponse("Not signed in") };
const notFound = { 404: errorResponse("No such post, or one the caller cannot see") };
const writeErrors = {
  ...memberErrors,
  ...notFound,
  403: errorResponse("Write not allowed"),
  503: errorResponse("Writes paused or service unavailable"),
};
/** Edit and delete: someone else's visible post is 403, not 404. */
const ownPostErrors = {
  ...writeErrors,
  403: errorResponse("Not the post's author, or consent, onboarding, ban or cross-origin refusal"),
};

export const listFeedRoute = createRoute({
  method: "get",
  path: "/api/v1/feeds/{feed}",
  operationId: "listFeed",
  tags,
  request: { params: feedParams, query: feedQuery },
  responses: { 200: jsonResponse(postPageSchema, "Chronological feed"), ...memberErrors },
});
export const listRankedFeedRoute = createRoute({
  method: "get",
  path: "/api/v1/feeds/{feed}/snapshots",
  operationId: "listRankedFeed",
  tags,
  request: { params: rankParams, query: rankRead },
  responses: {
    200: jsonResponse(rankedPostPageSchema, "Page of an existing ranked feed"),
    ...memberErrors,
  },
});
export const createFeedSnapshotRoute = createRoute({
  method: "post",
  path: "/api/v1/feeds/{feed}/snapshots",
  operationId: "createFeedSnapshot",
  tags,
  request: {
    params: rankParams,
    body: { ...jsonResponse(rankStart, "Ranking filters"), required: true },
  },
  responses: {
    200: jsonResponse(rankedPostPageSchema, "First page of a new ranked feed"),
    ...writeErrors,
  },
});
export const listUserPostsRoute = createRoute({
  method: "get",
  path: "/api/v1/users/{userId}/posts",
  operationId: "listUserPosts",
  tags,
  request: {
    params: userIdParam,
    query: page.extend({
      kind: postKind.optional(),
      includeReplies: booleanText.optional(),
      includeReposts: booleanText.optional(),
    }),
  },
  responses: { 200: jsonResponse(postPageSchema, "Profile activity"), ...memberErrors },
});
export const listPostRepliesRoute = createRoute({
  method: "get",
  path: "/api/v1/posts/{postId}/replies",
  operationId: "listPostReplies",
  tags,
  request: {
    params: postIdParam,
    query: page.extend({ authorId: z.string().max(CURSOR_ID_MAX_LENGTH).optional() }),
  },
  responses: {
    200: jsonResponse(replyPageSchema, "Direct replies and initial continuation slices"),
    ...readErrors,
  },
});
export const listReplyContinuationRoute = createRoute({
  method: "get",
  path: "/api/v1/posts/{postId}/replies/continuation",
  operationId: "listReplyContinuation",
  tags,
  request: { params: postIdParam, query: page },
  responses: {
    200: jsonResponse(postPageSchema, "Continuation under the reply identified by postId"),
    ...readErrors,
    ...notFound,
  },
});
export const listBookmarksRoute = createRoute({
  method: "get",
  path: "/api/v1/me/bookmarks",
  operationId: "listBookmarks",
  tags,
  request: { query: page },
  responses: {
    200: jsonResponse(bookmarkedPostPageSchema, "The caller's saved posts"),
    ...memberErrors,
  },
});
export const getPostThreadRoute = createRoute({
  method: "get",
  path: "/api/v1/posts/{postId}",
  operationId: "getPostThread",
  tags,
  request: { params: postIdParam },
  responses: {
    200: jsonResponse(threadSchema, "One post and its visible ancestors"),
    ...readErrors,
    ...notFound,
  },
});
export const getLinkCardRoute = createRoute({
  method: "get",
  path: "/api/v1/link-cards",
  operationId: "getLinkCard",
  tags,
  request: { query: linkCardInput },
  responses: {
    200: jsonResponse(linkCardResultSchema, "A cached link card, if available"),
    ...readErrors,
  },
});
export const resolveLinkCardRoute = createRoute({
  method: "post",
  path: "/api/v1/link-cards",
  operationId: "resolveLinkCard",
  tags,
  request: { body: { ...jsonResponse(linkCardInput, "URL to resolve"), required: true } },
  responses: {
    200: jsonResponse(linkCardResultSchema, "A resolved link card, if available"),
    ...writeErrors,
  },
});
export const createPostRoute = createRoute({
  method: "post",
  path: "/api/v1/posts",
  operationId: "createPost",
  tags,
  request: { body: { content: { "multipart/form-data": { schema: createForm } }, required: true } },
  responses: {
    200: jsonResponse(createPostResultSchema, "Created post or video submission"),
    ...writeErrors,
    413: errorResponse("Body too large"),
    501: errorResponse("Image storage or video uploads not configured"),
  },
});
export const editPostRoute = createRoute({
  method: "patch",
  path: "/api/v1/posts/{postId}",
  operationId: "editPost",
  tags,
  request: {
    params: postIdParam,
    body: { ...jsonResponse(z.object({ content: postContent }), "New text"), required: true },
  },
  responses: { 200: jsonResponse(editPostResultSchema, "Edited text"), ...ownPostErrors },
});
export const deletePostRoute = createRoute({
  method: "delete",
  path: "/api/v1/posts/{postId}",
  operationId: "deletePost",
  tags,
  request: { params: postIdParam },
  responses: { 200: jsonResponse(deletePostResultSchema, "Post tombstone"), ...ownPostErrors },
});

function reactionRoute<
  Path extends `/api/v1/posts/{postId}/${string}`,
  Method extends "put" | "delete",
  Schema extends z.ZodType,
>(path: Path, method: Method, operationId: string, schema: Schema) {
  return createRoute({
    method,
    path,
    operationId,
    tags,
    request: { params: postIdParam },
    responses: { 200: jsonResponse(schema, "Updated viewer reaction"), ...writeErrors },
  });
}
const likesPath = "/api/v1/posts/{postId}/likes";
const repostsPath = "/api/v1/posts/{postId}/reposts";
const bookmarksPath = "/api/v1/posts/{postId}/bookmarks";
export const likePostRoute = reactionRoute(likesPath, "put", "likePost", likeResultSchema);
export const unlikePostRoute = reactionRoute(likesPath, "delete", "unlikePost", likeResultSchema);
export const repostPostRoute = reactionRoute(repostsPath, "put", "repostPost", repostResultSchema);
export const unrepostPostRoute = reactionRoute(
  repostsPath,
  "delete",
  "unrepostPost",
  repostResultSchema,
);
export const bookmarkPostRoute = reactionRoute(
  bookmarksPath,
  "put",
  "bookmarkPost",
  bookmarkResultSchema,
);
export const unbookmarkPostRoute = reactionRoute(
  bookmarksPath,
  "delete",
  "unbookmarkPost",
  bookmarkResultSchema,
);

export const postRoutes = [
  listFeedRoute,
  listRankedFeedRoute,
  createFeedSnapshotRoute,
  listUserPostsRoute,
  listPostRepliesRoute,
  listReplyContinuationRoute,
  listBookmarksRoute,
  getPostThreadRoute,
  getLinkCardRoute,
  resolveLinkCardRoute,
  createPostRoute,
  editPostRoute,
  deletePostRoute,
  likePostRoute,
  unlikePostRoute,
  repostPostRoute,
  unrepostPostRoute,
  bookmarkPostRoute,
  unbookmarkPostRoute,
] as const;
